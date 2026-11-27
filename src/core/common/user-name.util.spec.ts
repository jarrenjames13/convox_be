import { composeFullName, splitFullName } from './user-name.util';

describe('user name utilities', () => {
  it('splits a full name into a first name and the remaining last name', () => {
    expect(splitFullName('  Alex   Marie Agent  ')).toEqual({
      firstName: 'Alex',
      lastName: 'Marie Agent',
      fullName: 'Alex Marie Agent',
    });
  });

  it('keeps mononyms usable for legacy records', () => {
    expect(splitFullName('Madonna')).toEqual({
      firstName: 'Madonna',
      lastName: null,
      fullName: 'Madonna',
    });
  });

  it('composes the compatibility full name from name parts', () => {
    expect(composeFullName(' Alex ', ' Agent ')).toBe('Alex Agent');
    expect(composeFullName('Alex', null)).toBe('Alex');
  });
});
